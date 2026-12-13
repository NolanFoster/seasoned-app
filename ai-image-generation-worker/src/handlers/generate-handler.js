/**
 * Generate handler for AI image generation
 */

import { generatePromptFromRecipe } from '../utils/prompt-generator.js';
import { uploadImageToR2 } from '../utils/r2-uploader.js';
import { validateRecipe } from '../utils/validator.js';

export async function handleGenerate(request, env, _ctx) {
  try {
    // Parse request body
    const body = await request.json();
    
    // Validate recipe data
    const validationResult = validateRecipe(body.recipe);
    if (!validationResult.valid) {
      return new Response(JSON.stringify({
        success: false,
        error: 'Invalid recipe data',
        details: validationResult.errors
      }), {
        status: 400,
        headers: {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    const { recipe, style = 'realistic', aspectRatio = '1:1' } = body;
    
    // Generate a descriptive prompt from the recipe
    const prompt = generatePromptFromRecipe(recipe, style);
    
    console.log('Generating image with prompt:', prompt);

    // Generate image using FLUX model. The model's input schema is strict
    // (additionalProperties: false) and accepts only `prompt` and `steps`;
    // any other field (e.g. num_steps/width/height) makes Workers AI reject
    // the request. FLUX schnell always returns a 1024x1024 image.
    const imageResponse = await env.AI.run(
      '@cf/black-forest-labs/flux-1-schnell',
      {
        prompt: prompt.slice(0, 2048), // schema maxLength
        steps: 4 // FLUX schnell is optimized for 4 steps (max 8)
      }
    );

    // Check if image generation was successful
    if (!imageResponse || !imageResponse.image) {
      throw new Error('Image generation failed');
    }

    // Generate unique image ID
    const imageId = generateImageId(recipe);
    
    // Upload image to R2
    const imageUrl = await uploadImageToR2(
      env.AI_GENERATED_RECIPE_IMAGES,
      imageResponse.image,
      imageId,
      env.IMAGE_DOMAIN
    );

    // Return success response
    return new Response(JSON.stringify({
      success: true,
      imageUrl: imageUrl,
      imageId: imageId,
      metadata: {
        recipeName: recipe.name || recipe.title,
        style: style,
        aspectRatio: aspectRatio,
        generatedAt: new Date().toISOString()
      }
    }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });

  } catch (error) {
    // Log the message explicitly: Workers Logs only keeps the stack for Error
    // objects, which hides the actual Workers AI error text.
    console.error('Image generation error:', error?.message || String(error));
    
    return new Response(JSON.stringify({
      success: false,
      error: 'Failed to generate image',
      message: error.message
    }), {
      status: 500,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }
}

/**
 * Generate unique image ID for the recipe
 */
function generateImageId(recipe) {
  const timestamp = Date.now();
  const randomSuffix = Math.random().toString(36).substr(2, 9);
  const recipeName = (recipe.name || recipe.title || 'recipe')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '-')
    .replace(/-+/g, '-')
    .substring(0, 50);
  
  return `recipe-${recipeName}-${timestamp}-${randomSuffix}`;
}